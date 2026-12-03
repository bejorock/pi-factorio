# Pi Factorio

One Pi extension package, organized by feature. No monorepo or build step: Pi loads the TypeScript entry point directly.

## Try it locally

Use Node.js 22.19 or newer. Pi 1.6.1 is the tested host. Factorio is not published to npm yet.

```sh
npm ci
npm run dev
```

In Pi, run `/factorio-status`. It should show **Pi Factorio is loaded.** To try the first feature, prompt Pi with **Use `questionnaire` to ask whether I want to run or skip the tests. Don't run anything.** Pick an option or press Esc to cancel.

Factorio also styles your messages as right-aligned `You` cards on Pi 1.6.1 and 1.7.0. This is included and enabled by default in the terminal; no extra extension or theme selection is needed. Cards use your current Pi theme’s colors. Assistant messages, tools, and saved prompts are unchanged. Other Pi versions keep their native layout.

## Factorio settings

Open `/factorio-config` in Pi for Factorio’s settings menu. It groups settings into sections, shows current values, and lets you search and edit in place. In **Ask integrations**, you can enable or disable an installed answer adapter by name, with no changes to Pi startup. In **Model categories**, choose a model for `high`, `medium`, or `low`, then set `modelCategory: medium` in a profile to use that mapping. Changes apply to future launches. Factorio stores its settings separately from Pi’s in `~/.pi/agent/factorio-settings.json` (or under `$PI_CODING_AGENT_DIR`). See [model selection and per-call overrides](src/features/subagents/README.md#choose-a-model-category).

## Workspace files

Factorio looks for agent profiles in `.pi/extensions/pi-factorio/agents/` and saved workflows in `.pi/extensions/pi-factorio/workflows/`, relative to the workspace where you start Pi. Move any old `.pi/agents/` or personal profiles you want to use into the workspace's `agents/` directory.

For ordinary delegation, ask Pi to run a configured profile. It uses `subagent_run({ agent, task })`. You can also type `/subagents` to choose a profile and give it a task without a parent-model turn. Workflows keep their existing `activity("subagent", …)` interface.

Workflow runs and standalone subagents automatically keep private records and child Pi transcripts under `.pi/extensions/pi-factorio/runs/`. Open `/workflow-runs` for workflows or `/subagent-runs` for standalone tasks. The standalone panel shows live local tasks and recent workspace history, including the model used when recorded. Press `T` to open a read-only child transcript in either panel or a saved conversation in `/subagent-instances`. Agents can query history with `list_factorio_workflow_runs` or `subagent_history`. For saved named conversations rather than past runs, use `/subagent-instances` or ask Pi to call `list_subagent_instances({})`. Keep `runs/` out of Git; transcripts can contain sensitive data and are not automatically pruned. Workflow recovery remains opt-in and requires the original eligible Pi session branch.

In the terminal, subagent and workflow results show compact status cards. Expand tool output with `Ctrl+O` (Pi’s default binding) to read the report. Discover **saved scripts** with `list_factorio_workflows({})`. For **past runs**, start with `list_factorio_workflow_runs({})` if you don’t have a Run ID. The **Run ID** is for status and recovery; the **Draft ID** is only for saving inline source with `workflow_save`.

## Workflow run state

[Workflow run state](src/features/workflow/README.md#store-progress-in-workflow-run-state) lets an opted-in script and explicitly granted workflow agents save incremental progress in the same private key-value store. A new run starts empty; resuming an interrupted run reopens its store and checks what happened using the workflow journal.

## Todo

Ask Pi to track a checklist with `todo`, then open `/todos` to browse the current session branch. The widget above the editor shows active work; **Ctrl+Shift+T** collapses or expands it. [Todo setup and the switch from RPIV](src/features/todos/README.md) explain how to disable RPIV before loading Factorio's identically named tool and command. Factorio does not change your Pi configuration or import old RPIV tasks.

## Herdr status

In a Herdr pane with the [official Pi integration](https://herdr.dev/tui/docs/integrations/) installed, Factorio automatically adds activity to the existing Pi agent row: for example, **Working · Waiting for provider**, **Working · Running Bash**, or **Working · Workflow · 3 agents running**. Factorio questionnaires and standard Pi extension dialogs that need an answer during a turn show **Blocked · Waiting for your answer**. Browsing `/workflow-runs` or another read-only panel does not block the agent.

Herdr's Pi integration still owns agent state, waits, and session restore. Factorio doesn't create rows for child agents or send prompt text, paths, or results. [Custom Herdr sidebar rows](https://herdr.dev/tui/docs/configuration/) can use `factorio_activity` and `factorio_todo` for the activity and Todo counts. No settings changes are needed for the status label. This is local status only, not remote answering; Moshi is separate.

## Extension events

Other extensions in the same Pi session can subscribe with `pi.events.on` to [`factorio:ask:opened` and `factorio:ask:closed`](src/features/ask/README.md). Those events contain request metadata, not question text or answers. [Todo change, reset, and snapshot events](skills/factorio-todos/references/events.md) let same-process extensions observe the active task list. Use Pi's standard `tool_execution_start` and `tool_execution_end` hooks to observe Factorio tool calls; subagents and workflows do not publish their own lifecycle events, and a parent hook does not see tools executed locally in child Pi processes.

## Bundled skills

Pi discovers these skills whenever it loads the **package**, for example with `npm run dev` (`pi -e .`). Loading only `src/index.ts` does not load the package's skills. Pi shows their names and descriptions to the model, which can read the full guide when it is relevant. You can also invoke one directly:

- [`/skill:factorio-ask`](skills/factorio-ask/SKILL.md) — ask for a concrete choice or put several decisions in one questionnaire.
- [`/skill:factorio-subagents`](skills/factorio-subagents/SKILL.md) — delegate bounded tasks and handle replies, waits, and results.
- [`/skill:factorio-todos`](skills/factorio-todos/SKILL.md) — create, update, and inspect concrete tasks and their dependencies.
- [`/skill:factorio-workflows`](skills/factorio-workflows/SKILL.md) — draft, validate, run, and recover script-based workflows.

These are usage guides, not agent profiles or new permissions. They ship in the same package as the extension; there is nothing else to install.

## Layout

```text
src/
  index.ts       Pi entry point; wires features together
  core/          Shared harness code and the status smoke command
  features/
    ask/         Ask users questions and validate answers
    herdr/       Show Pi and Factorio activity in Herdr
    notes/       Capture and retrieve notes
    todos/       Track actionable tasks and their status
    permission/  Decide which actions require approval
    subagents/   Discover and run individual agents
    workflow/    Run script bodies and report phase progress
    teams/       Coordinate agents by role and assignment
skills/          Agent-facing usage guides bundled with the package
test/            Tests using Node's built-in test runner
```

Notes, permissions, and teams are layout placeholders. Child-local calls do not go through the caller's tool hooks; Factorio does not add a separate permission system.

[Ask](src/features/ask/README.md) shows single questions or short questionnaires, with optional Markdown previews and native answering through the stock Moshi Pi hook. [Standalone subagents](src/features/subagents/README.md) use `list_agents` and `subagent_run` to run one configured agent. The advanced `subagent` tool runs batches of up to eight tasks, with at most four children running at once. Granted Pi built-ins run in the child’s directory. Agents granted `questionnaire` use the caller’s questionnaire, one dialog at a time; `ask` remains Pi-only. The separate, opt-in `ask_supervisor` tool is child-only: individual children can pause for a parent agent decision without opening a human questionnaire or stopping their siblings. Long-running children have no fixed runtime limit after startup; `subagent_wait` can show status, rejoin, or cancel an open run. Optional wait limits return control without killing the child. [Workflows](src/features/workflow/README.md) run trusted JavaScript from `.pi/extensions/pi-factorio/workflows/<name>.js` with top-level `await` and optional progress phases. Use `/workflows` to pick a script or ask Pi to run it by name. Factorio does not ask for a separate approval. The terminal shows phase progress. Scripts can declare Pi tool grants, including Bash and attached standalone delegation. `/workflow-runs` opens a workflow-only panel with recent runs, individual agent status, and live controls to pause or stop the attached run or stop or restart a running workflow agent. Opt-in recoverable scripts can resume an interrupted run from recorded activity results in the same saved Pi session. A separate opt-in lets you replay one agent or an agent-only phase without rerunning the script or its downstream work. See the [architecture and porting guide](docs/architecture.md) for how the pieces fit together and the [foundation completion gates](docs/foundation.md) for what's verified and what's still missing.

For one-off work, ask Pi to run an [isolated inline workflow](src/features/workflow/README.md#run-an-inline-draft-then-optionally-save-it). Inline drafts can use Pi’s `read` tool or fan out to configured agents and join their results without saving a file first. Saving is separate and never overwrites a file.

## Verify and release

```sh
npm run check
npm test
npm run check:package
```

The package check builds a temporary tarball, installs its runtime dependencies without extra copies of Pi, and loads it in a clean Pi session. The tarball includes the extension source, skills, documentation, and changelog, not tests or development dependencies. See the [release checklist](docs/releasing.md) for approval and publishing steps.

Once published under the proposed name, users can install the whole extension with `pi install npm:pi-factorio`. In a running Pi session, use `/reload` after installing.
